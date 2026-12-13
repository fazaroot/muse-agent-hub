//! Lampiran chat dan situs static: metadata di SQLite, file di disk
//! (<data_dir>/attachments, <data_dir>/sites — dikelola hub-server).
//! File lampiran tidak pernah dieksekusi; situs hanya disajikan static.

use crate::error::{HubError, HubResult};
use crate::models::*;
use crate::service::{audit, now_str, resolve_channel_id, slugify, Hub};
use rusqlite::{params, Connection, OptionalExtension};

const ATT_COLS: &str =
    "id,message_id,channel_id,filename,stored_name,size,mime,kind,sender_name,created_at";

fn map_attachment(r: &rusqlite::Row) -> rusqlite::Result<AttachmentRecord> {
    let id: i64 = r.get(0)?;
    Ok(AttachmentRecord {
        view: AttachmentView {
            id,
            message_id: r.get(1)?,
            channel_id: r.get(2)?,
            filename: r.get(3)?,
            size: r.get(5)?,
            mime: r.get(6)?,
            kind: r.get(7)?,
            sender_name: r.get(8)?,
            created_at: r.get(9)?,
            download_url: format!("/api/attachments/{}/download", id),
        },
        stored_name: r.get(4)?,
    })
}

/// Lampiran untuk sekumpulan pesan, dikelompokkan per message_id.
pub(crate) fn attachments_for_messages(
    conn: &Connection,
    messages: &mut [MessageView],
) -> HubResult<()> {
    if messages.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = messages.iter().map(|m| m.id.to_string()).collect();
    let sql = format!(
        "SELECT {} FROM attachments WHERE message_id IN ({}) ORDER BY id",
        ATT_COLS,
        ids.join(",")
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows: Vec<AttachmentRecord> =
        stmt.query_map([], map_attachment)?.collect::<Result<_, _>>()?;
    for rec in rows {
        if let Some(m) = messages.iter_mut().find(|m| m.id == rec.view.message_id) {
            m.attachments.push(rec.view);
        }
    }
    Ok(())
}

pub struct NewAttachment {
    pub message_id: i64,
    pub channel_id: String,
    pub filename: String,
    pub stored_name: String,
    pub size: i64,
    pub mime: String,
    pub kind: String,
    pub sender_name: String,
}

fn site_view(row: (String, String, String, i64, i64)) -> SiteView {
    SiteView {
        url: format!("/sites/{}/", row.0),
        slug: row.0,
        name: row.1,
        created_at: row.2,
        file_count: row.3,
        total_size: row.4,
    }
}

impl Hub {
    // ---------- lampiran ----------

    pub fn record_attachment(&self, input: NewAttachment) -> HubResult<AttachmentView> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO attachments (message_id,channel_id,filename,stored_name,size,mime,kind,sender_name,created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![
                input.message_id,
                input.channel_id,
                input.filename,
                input.stored_name,
                input.size,
                input.mime,
                input.kind,
                input.sender_name,
                now_str()
            ],
        )?;
        let id = conn.last_insert_rowid();
        audit(
            &conn,
            "user",
            "admin",
            "attachment_uploaded",
            "attachment",
            &id.to_string(),
            &input.filename,
        );
        Ok(self.attachment_record_locked(&conn, id)?.view)
    }

    fn attachment_record_locked(
        &self,
        conn: &Connection,
        id: i64,
    ) -> HubResult<AttachmentRecord> {
        conn.query_row(
            &format!("SELECT {} FROM attachments WHERE id=?1", ATT_COLS),
            [id],
            map_attachment,
        )
        .optional()?
        .ok_or_else(|| HubError::not_found(format!("lampiran {} tidak ditemukan", id)))
    }

    pub fn get_attachment_record(&self, id: i64) -> HubResult<AttachmentRecord> {
        let conn = self.conn.lock().unwrap();
        self.attachment_record_locked(&conn, id)
    }

    /// Metadata lampiran terbaru; `channel_ref` opsional (id atau slug).
    pub fn list_attachments(
        &self,
        channel_ref: Option<&str>,
        limit: i64,
    ) -> HubResult<Vec<AttachmentView>> {
        let conn = self.conn.lock().unwrap();
        let channel_id = match channel_ref {
            Some(r) if !r.trim().is_empty() => Some(resolve_channel_id(&conn, r)?),
            _ => None,
        };
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM attachments
             WHERE (?1 IS NULL OR channel_id=?1)
             ORDER BY id DESC LIMIT ?2",
            ATT_COLS
        ))?;
        let rows: Vec<AttachmentRecord> = stmt
            .query_map(params![channel_id, limit.clamp(1, 500)], map_attachment)?
            .collect::<Result<_, _>>()?;
        Ok(rows.into_iter().map(|r| r.view).collect())
    }

    // ---------- situs static ----------

    /// Slug situs unik dari usulan: hanya [a-z0-9-], tambah suffix -2, -3, …
    /// bila bentrok. Usulan kosong/tidak valid menjadi "situs".
    pub fn unique_site_slug(&self, desired: &str) -> HubResult<String> {
        let base = slugify(desired);
        let base = if base.is_empty() { "situs".to_string() } else { base };
        let conn = self.conn.lock().unwrap();
        let mut candidate = base.clone();
        let mut n = 2;
        loop {
            let exists: i64 = conn.query_row(
                "SELECT COUNT(*) FROM sites WHERE slug=?1",
                [&candidate],
                |r| r.get(0),
            )?;
            if exists == 0 {
                return Ok(candidate);
            }
            candidate = format!("{}-{}", base, n);
            n += 1;
        }
    }

    pub fn register_site(
        &self,
        slug: &str,
        name: &str,
        file_count: i64,
        total_size: i64,
    ) -> HubResult<SiteView> {
        let conn = self.conn.lock().unwrap();
        let res = conn.execute(
            "INSERT INTO sites (slug,name,created_at,file_count,total_size) VALUES (?1,?2,?3,?4,?5)",
            params![slug, name, now_str(), file_count, total_size],
        );
        if let Err(e) = res {
            if e.to_string().contains("UNIQUE") {
                return Err(HubError::Conflict(format!(
                    "slug situs '{}' sudah dipakai",
                    slug
                )));
            }
            return Err(e.into());
        }
        audit(&conn, "user", "admin", "site_deployed", "site", slug, name);
        self.site_locked(&conn, slug)
    }

    fn site_locked(&self, conn: &Connection, slug: &str) -> HubResult<SiteView> {
        conn.query_row(
            "SELECT slug,name,created_at,file_count,total_size FROM sites WHERE slug=?1",
            [slug],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                ))
            },
        )
        .optional()?
        .map(site_view)
        .ok_or_else(|| HubError::not_found(format!("situs '{}' tidak ditemukan", slug)))
    }

    pub fn get_site(&self, slug: &str) -> HubResult<SiteView> {
        let conn = self.conn.lock().unwrap();
        self.site_locked(&conn, slug)
    }

    pub fn list_sites(&self) -> HubResult<Vec<SiteView>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT slug,name,created_at,file_count,total_size FROM sites ORDER BY created_at DESC, slug",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?.into_iter().map(site_view).collect())
    }

    pub fn delete_site(&self, slug: &str) -> HubResult<()> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("DELETE FROM sites WHERE slug=?1", [slug])?;
        if n == 0 {
            return Err(HubError::not_found(format!(
                "situs '{}' tidak ditemukan",
                slug
            )));
        }
        audit(&conn, "user", "admin", "site_deleted", "site", slug, "");
        Ok(())
    }
}
