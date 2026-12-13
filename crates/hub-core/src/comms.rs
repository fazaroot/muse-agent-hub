use crate::error::{HubError, HubResult};
use crate::models::*;
use crate::files::attachments_for_messages;
use crate::service::{agent_view, audit, channel_view, is_member, now_str, resolve_channel_id, Hub};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use std::time::Instant;

const MSG_COLS: &str = "m.id,m.channel_id,c.slug,m.sender_type,m.sender_agent_id,m.sender_name,
    m.content,m.reply_to_id,m.thread_id,m.depth,m.mentions_json,m.mention_ids_json,
    m.client_msg_id,m.created_at";

fn map_message(r: &rusqlite::Row) -> rusqlite::Result<MessageView> {
    let mentions_json: String = r.get(10)?;
    let ids_json: String = r.get(11)?;
    Ok(MessageView {
        id: r.get(0)?,
        channel_id: r.get(1)?,
        channel_slug: r.get(2)?,
        sender_type: r.get(3)?,
        sender_agent_id: r.get(4)?,
        sender_name: r.get(5)?,
        content: r.get(6)?,
        reply_to_id: r.get(7)?,
        thread_id: r.get(8)?,
        depth: r.get(9)?,
        mentions: serde_json::from_str(&mentions_json).unwrap_or_default(),
        mention_agent_ids: serde_json::from_str(&ids_json).unwrap_or_default(),
        client_msg_id: r.get(12)?,
        attachments: Vec::new(), // diisi attachments_for_messages
        created_at: r.get(13)?,
    })
}

fn message_by_id(conn: &Connection, id: i64) -> HubResult<MessageView> {
    let mut msg = conn.query_row(
        &format!(
            "SELECT {} FROM messages m JOIN channels c ON c.id=m.channel_id WHERE m.id=?1",
            MSG_COLS
        ),
        [id],
        map_message,
    )
    .optional()?
    .ok_or_else(|| HubError::not_found(format!("message {} not found", id)))?;
    attachments_for_messages(conn, std::slice::from_mut(&mut msg))?;
    Ok(msg)
}

fn parse_mentions(conn: &Connection, content: &str) -> HubResult<(Vec<String>, Vec<String>)> {
    let mut names = Vec::new();
    let mut ids = Vec::new();
    let chars: Vec<char> = content.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '@' && (i == 0 || chars[i - 1].is_whitespace()) {
            let mut j = i + 1;
            let mut name = String::new();
            while j < chars.len()
                && (chars[j].is_ascii_alphanumeric() || chars[j] == '_' || chars[j] == '-')
            {
                name.push(chars[j]);
                j += 1;
            }
            if !name.is_empty() {
                let found: Option<(String, String)> = conn
                    .query_row(
                        "SELECT id,name FROM agents WHERE name=?1 COLLATE NOCASE",
                        [&name],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if let Some((id, real_name)) = found {
                    if !ids.contains(&id) {
                        ids.push(id);
                        names.push(real_name);
                    }
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
    Ok((names, ids))
}

fn validate_content(content: &str) -> HubResult<String> {
    let trimmed = content.trim();
    let len = trimmed.chars().count();
    if len == 0 || len > 8000 {
        return Err(HubError::validation("content must be 1..=8000 characters"));
    }
    Ok(trimmed.to_string())
}

pub struct PostMessage {
    pub channel_ref: String,
    pub content: String,
    pub reply_to_id: Option<i64>,
    pub client_msg_id: Option<String>,
    /// Extra mention target (mention_agent tool) even if not in content text.
    pub force_mention_agent_id: Option<String>,
}

impl Hub {
    fn check_rate_limit(&self, agent_id: &str, limit: i64) -> HubResult<()> {
        let mut map = self.rate.lock().unwrap();
        let now = Instant::now();
        let entry = map.entry(agent_id.to_string()).or_default();
        entry.retain(|t| now.duration_since(*t).as_secs() < 60);
        if entry.len() as i64 >= limit {
            return Err(HubError::RateLimited(format!(
                "rate limit exceeded: max {} messages per minute per agent",
                limit
            )));
        }
        entry.push(now);
        Ok(())
    }

    /// Post as admin user "Astr" (REST). No membership/rate limit for admin.
    pub fn post_message_admin(&self, input: PostMessage) -> HubResult<MessageView> {
        self.post_message(None, input)
    }

    /// Post as an agent (MCP). Membership, depth cap, dedup, rate limit apply.
    pub fn post_message_agent(&self, agent: &AgentView, input: PostMessage) -> HubResult<MessageView> {
        self.post_message(Some(agent), input)
    }

    fn post_message(&self, agent: Option<&AgentView>, input: PostMessage) -> HubResult<MessageView> {
        let content = validate_content(&input.content)?;
        let mut conn = self.conn.lock().unwrap();
        let channel_id = resolve_channel_id(&conn, &input.channel_ref)?;
        let channel = channel_view(&conn, &channel_id)?;

        if let Some(agent) = agent {
            if !is_member(&conn, &channel_id, &agent.id)? {
                return Err(HubError::forbidden(format!(
                    "agent {} is not a member of #{}; join the channel first{}",
                    agent.name,
                    channel.slug,
                    if channel.is_private { " (private: admin must add you)" } else { "" }
                )));
            }
        }

        // Dedup: same agent (or admin user) + client_msg_id returns old message.
        if let Some(cmid) = &input.client_msg_id {
            if !cmid.trim().is_empty() {
                let existing: Option<i64> = match agent {
                    Some(a) => conn
                        .query_row(
                            "SELECT id FROM messages WHERE sender_agent_id=?1 AND client_msg_id=?2",
                            params![a.id, cmid],
                            |r| r.get(0),
                        )
                        .optional()?,
                    None => conn
                        .query_row(
                            "SELECT id FROM messages WHERE sender_type='user' AND client_msg_id=?1",
                            [cmid],
                            |r| r.get(0),
                        )
                        .optional()?,
                };
                if let Some(id) = existing {
                    return message_by_id(&conn, id);
                }
            }
        }

        let settings = self.settings_locked(&conn)?;
        let (depth, thread_id) = match input.reply_to_id {
            Some(parent_id) => {
                let parent = message_by_id(&conn, parent_id)?;
                if parent.channel_id != channel_id {
                    return Err(HubError::validation(
                        "reply_to_id belongs to a different channel",
                    ));
                }
                let d = parent.depth + 1;
                if d > settings.max_depth {
                    return Err(HubError::validation(format!(
                        "max reply depth {} exceeded (anti-loop); start a new thread instead",
                        settings.max_depth
                    )));
                }
                (d, parent.thread_id)
            }
            None => (0, 0), // thread_id fixed to own id after insert
        };

        if let Some(agent) = agent {
            self.check_rate_limit(&agent.id, settings.rate_limit_per_min)?;
        }

        let (mut mention_names, mut mention_ids) = parse_mentions(&conn, &content)?;
        if let Some(target_id) = &input.force_mention_agent_id {
            let target = agent_view(&conn, target_id)?;
            if !mention_ids.contains(&target.id) {
                mention_ids.push(target.id);
                mention_names.push(target.name);
            }
        }

        let (sender_type, sender_agent_id, sender_name) = match agent {
            Some(a) => ("agent", Some(a.id.clone()), a.name.clone()),
            None => ("user", None, "Astr".to_string()),
        };
        let now = now_str();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO messages (channel_id,sender_type,sender_agent_id,sender_name,content,
             reply_to_id,thread_id,depth,mentions_json,mention_ids_json,client_msg_id,created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![
                channel_id,
                sender_type,
                sender_agent_id,
                sender_name,
                content,
                input.reply_to_id,
                thread_id,
                depth,
                serde_json::to_string(&mention_names).unwrap(),
                serde_json::to_string(&mention_ids).unwrap(),
                input.client_msg_id.filter(|s| !s.trim().is_empty()),
                now
            ],
        )?;
        let msg_id = tx.last_insert_rowid();
        if input.reply_to_id.is_none() {
            tx.execute("UPDATE messages SET thread_id=?1 WHERE id=?1", [msg_id])?;
            tx.execute(
                "INSERT OR IGNORE INTO message_threads (id,channel_id,root_message_id,created_at,updated_at)
                 VALUES (?1,?2,?1,?3,?3)",
                params![msg_id, channel_id, now],
            )?;
        } else {
            tx.execute(
                "UPDATE message_threads SET updated_at=?1 WHERE id=?2",
                params![now, thread_id],
            )?;
        }
        audit(
            &tx,
            sender_type,
            sender_agent_id.as_deref().unwrap_or("admin"),
            "message_created",
            "message",
            &msg_id.to_string(),
            &channel.slug,
        );
        tx.commit()?;
        message_by_id(&conn, msg_id)
    }

    pub fn reply_message_agent(
        &self,
        agent: &AgentView,
        message_id: i64,
        content: String,
        client_msg_id: Option<String>,
    ) -> HubResult<MessageView> {
        let channel_id = {
            let conn = self.conn.lock().unwrap();
            message_by_id(&conn, message_id)?.channel_id
        };
        self.post_message_agent(
            agent,
            PostMessage {
                channel_ref: channel_id,
                content,
                reply_to_id: Some(message_id),
                client_msg_id,
                force_mention_agent_id: None,
            },
        )
    }

    pub fn list_messages_admin(
        &self,
        channel_ref: &str,
        limit: i64,
        before_id: Option<i64>,
    ) -> HubResult<Vec<MessageView>> {
        let conn = self.conn.lock().unwrap();
        let channel_id = resolve_channel_id(&conn, channel_ref)?;
        list_messages_locked(&conn, &channel_id, limit, before_id)
    }

    pub fn list_messages_agent(
        &self,
        agent: &AgentView,
        channel_ref: &str,
        limit: i64,
        before_id: Option<i64>,
    ) -> HubResult<Vec<MessageView>> {
        let conn = self.conn.lock().unwrap();
        let channel_id = resolve_channel_id(&conn, channel_ref)?;
        if !is_member(&conn, &channel_id, &agent.id)? {
            let ch = channel_view(&conn, &channel_id)?;
            return Err(HubError::forbidden(format!(
                "agent {} is not a member of #{}; join the channel first{}",
                agent.name,
                ch.slug,
                if ch.is_private { " (private: admin must add you)" } else { "" }
            )));
        }
        list_messages_locked(&conn, &channel_id, limit, before_id)
    }

    pub fn search_messages(&self, q: &str, limit: i64) -> HubResult<Vec<MessageView>> {
        if q.trim().is_empty() {
            return Err(HubError::validation("q must not be empty"));
        }
        let conn = self.conn.lock().unwrap();
        let pattern = format!("%{}%", q.trim());
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM messages m JOIN channels c ON c.id=m.channel_id
             WHERE m.content LIKE ?1 ORDER BY m.id DESC LIMIT ?2",
            MSG_COLS
        ))?;
        let mut rows: Vec<MessageView> =
            stmt.query_map(params![pattern, limit.clamp(1, 500)], map_message)?.collect::<Result<_, _>>()?;
        drop(stmt);
        attachments_for_messages(&conn, &mut rows)?;
        Ok(rows)
    }

    pub fn mark_message_read_admin(&self, message_id: i64) -> HubResult<()> {
        let conn = self.conn.lock().unwrap();
        let _ = message_by_id(&conn, message_id)?;
        conn.execute(
            "INSERT OR IGNORE INTO message_reads (message_id, agent_id, user_id, read_at)
             VALUES (?1, '', 'admin', ?2)",
            params![message_id, now_str()],
        )?;
        Ok(())
    }

    pub fn get_message(&self, message_id: i64) -> HubResult<MessageView> {
        let conn = self.conn.lock().unwrap();
        message_by_id(&conn, message_id)
    }

    /// Inbox: messages after cursor that mention the agent OR are in channels
    /// the agent is a member of (excluding own messages), plus active tasks
    /// assigned to the agent.
    pub fn poll_inbox(&self, agent: &AgentView, since_id: i64, limit: i64) -> HubResult<PollInbox> {
        let conn = self.conn.lock().unwrap();
        let limit = limit.clamp(1, 200);
        // Fetch candidates after cursor, filter mention/member in Rust for
        // correctness with the JSON mention list.
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM messages m JOIN channels c ON c.id=m.channel_id
             WHERE m.id > ?1 AND (m.sender_agent_id IS NULL OR m.sender_agent_id != ?2)
             ORDER BY m.id ASC LIMIT 1000",
            MSG_COLS
        ))?;
        let candidates: Vec<MessageView> =
            stmt.query_map(params![since_id, agent.id], map_message)?.collect::<Result<_, _>>()?;
        drop(stmt);
        let mut messages = Vec::new();
        let mut next_cursor = since_id;
        for m in candidates {
            let mentioned = m.mention_agent_ids.contains(&agent.id);
            let member = is_member(&conn, &m.channel_id, &agent.id)?;
            if mentioned || member {
                next_cursor = m.id;
                messages.push(m);
                if messages.len() as i64 >= limit {
                    break;
                }
            }
        }
        attachments_for_messages(&conn, &mut messages)?;
        drop(conn);
        self.expire_tasks()?;
        let tasks = self
            .list_tasks()?
            .into_iter()
            .filter(|t| {
                t.assigned_agent_ids.contains(&agent.id)
                    && (t.status == "pending" || t.status == "in_progress")
            })
            .collect();
        Ok(PollInbox { messages, tasks, next_cursor })
    }

    // ---------- tasks ----------
    pub fn expire_tasks(&self) -> HubResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE tasks SET status='expired', updated_at=?1
             WHERE status IN ('pending','in_progress')
               AND expires_at IS NOT NULL AND expires_at < ?1",
            [now_str()],
        )?;
        Ok(())
    }

    pub fn create_task(&self, input: CreateTaskInput, created_by: &str) -> HubResult<TaskView> {
        if input.title.trim().is_empty() || input.title.chars().count() > 300 {
            return Err(HubError::validation("title must be 1..=300 characters"));
        }
        let priority = input.priority.unwrap_or_else(|| "normal".to_string());
        if !["low", "normal", "high", "urgent"].contains(&priority.as_str()) {
            return Err(HubError::validation("priority must be low|normal|high|urgent"));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_str();
        let mut conn = self.conn.lock().unwrap();
        let settings = self.settings_locked(&conn)?;
        let expires_at = match input.expires_at {
            Some(e) => {
                DateTime::parse_from_rfc3339(&e)
                    .map_err(|_| HubError::validation("expires_at must be RFC3339"))?;
                Some(e)
            }
            None => Some(
                (Utc::now() + Duration::hours(settings.task_expiry_hours))
                    .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            ),
        };
        // Resolve assignees (ids + names) before insert.
        let mut assignee_ids: Vec<String> = Vec::new();
        for aid in input.assigned_agent_ids.iter().chain(input.agent_ids.iter()) {
            let a = agent_view(&conn, aid)?;
            if !assignee_ids.contains(&a.id) {
                assignee_ids.push(a.id);
            }
        }
        for name in &input.assignee_names {
            let a = self.get_agent_locked(&conn, name)?;
            if !assignee_ids.contains(&a.id) {
                assignee_ids.push(a.id);
            }
        }
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO tasks (id,title,description,status,priority,created_by,expires_at,created_at,updated_at)
             VALUES (?1,?2,?3,'pending',?4,?5,?6,?7,?7)",
            params![id, input.title.trim(), input.description, priority, created_by, expires_at, now],
        )?;
        for aid in &assignee_ids {
            tx.execute(
                "INSERT OR IGNORE INTO task_assignments (task_id,agent_id,assigned_at) VALUES (?1,?2,?3)",
                params![id, aid, now],
            )?;
        }
        audit(&tx, "user", created_by, "task_created", "task", &id, input.title.trim());
        tx.commit()?;
        task_view(&conn, &id)
    }

    fn get_agent_locked(&self, conn: &Connection, id_or_name: &str) -> HubResult<AgentView> {
        let real: Option<String> = conn
            .query_row(
                "SELECT id FROM agents WHERE id=?1 OR name=?1 COLLATE NOCASE",
                [id_or_name],
                |r| r.get(0),
            )
            .optional()?;
        let real = real
            .ok_or_else(|| HubError::not_found(format!("agent {} not found", id_or_name)))?;
        agent_view(conn, &real)
    }

    pub fn list_tasks(&self) -> HubResult<Vec<TaskView>> {
        self.expire_tasks()?;
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id FROM tasks ORDER BY created_at DESC")?;
        let ids: Vec<String> =
            stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<_, _>>()?;
        drop(stmt);
        ids.iter().map(|id| task_view(&conn, id)).collect()
    }

    pub fn get_task(&self, id: &str) -> HubResult<TaskView> {
        self.expire_tasks()?;
        let conn = self.conn.lock().unwrap();
        task_view(&conn, id)
    }

    pub fn update_task(&self, id: &str, input: UpdateTaskInput, actor: &str) -> HubResult<TaskView> {
        self.expire_tasks()?;
        if let Some(s) = &input.status {
            validate_status(s)?;
        }
        if let Some(p) = &input.priority {
            if !["low", "normal", "high", "urgent"].contains(&p.as_str()) {
                return Err(HubError::validation("priority must be low|normal|high|urgent"));
            }
        }
        let conn = self.conn.lock().unwrap();
        let cur = task_view(&conn, id)?;
        conn.execute(
            "UPDATE tasks SET title=?1, description=?2, status=?3, priority=?4, expires_at=?5, updated_at=?6
             WHERE id=?7",
            params![
                input.title.unwrap_or(cur.title),
                input.description.unwrap_or(cur.description),
                input.status.unwrap_or(cur.status),
                input.priority.unwrap_or(cur.priority),
                input.expires_at.or(cur.expires_at),
                now_str(),
                id
            ],
        )?;
        audit(&conn, "user", actor, "task_updated", "task", id, "");
        task_view(&conn, id)
    }

    pub fn set_task_status(&self, id: &str, status: &str, actor: &str) -> HubResult<TaskView> {
        validate_status(status)?;
        self.update_task(
            id,
            UpdateTaskInput { status: Some(status.to_string()), ..Default::default() },
            actor,
        )
    }

    pub fn delete_task(&self, id: &str) -> HubResult<()> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("DELETE FROM tasks WHERE id=?1", [id])?;
        if n == 0 {
            return Err(HubError::not_found(format!("task {} not found", id)));
        }
        audit(&conn, "user", "admin", "task_deleted", "task", id, "");
        Ok(())
    }

    pub fn assign_task(&self, task_id: &str, agent_ids: &[String], actor: &str) -> HubResult<TaskView> {
        self.expire_tasks()?;
        let mut conn = self.conn.lock().unwrap();
        let _ = task_view(&conn, task_id)?;
        let mut resolved = Vec::new();
        for aid in agent_ids {
            resolved.push(self.get_agent_locked(&conn, aid)?.id);
        }
        let tx = conn.transaction()?;
        for aid in &resolved {
            tx.execute(
                "INSERT OR IGNORE INTO task_assignments (task_id,agent_id,assigned_at) VALUES (?1,?2,?3)",
                params![task_id, aid, now_str()],
            )?;
        }
        audit(&tx, "user", actor, "task_assigned", "task", task_id, &resolved.join(","));
        tx.commit()?;
        task_view(&conn, task_id)
    }

    pub fn add_task_result(
        &self,
        task_id: &str,
        agent: Option<&AgentView>,
        content: &str,
    ) -> HubResult<TaskResultView> {
        let content = validate_content(content)?;
        let conn = self.conn.lock().unwrap();
        let _ = task_view(&conn, task_id)?;
        let id = uuid::Uuid::new_v4().to_string();
        let (agent_id, sender_name) = match agent {
            Some(a) => (Some(a.id.clone()), a.name.clone()),
            None => (None, "Astr".to_string()),
        };
        let now = now_str();
        conn.execute(
            "INSERT INTO task_results (id,task_id,agent_id,sender_name,content,created_at)
             VALUES (?1,?2,?3,?4,?5,?6)",
            params![id, task_id, agent_id, sender_name, content, now],
        )?;
        audit(
            &conn,
            if agent.is_some() { "agent" } else { "user" },
            agent.map(|a| a.id.as_str()).unwrap_or("admin"),
            "task_result_added",
            "task",
            task_id,
            "",
        );
        Ok(TaskResultView {
            id,
            task_id: task_id.to_string(),
            agent_id,
            sender_name,
            content,
            created_at: now,
        })
    }

    pub fn list_task_results(&self, task_id: &str) -> HubResult<Vec<TaskResultView>> {
        let conn = self.conn.lock().unwrap();
        let _ = task_view(&conn, task_id)?;
        task_results_locked(&conn, task_id)
    }

    pub fn task_report_markdown(&self, task_id: &str) -> HubResult<String> {
        let task = self.get_task(task_id)?;
        let mut md = String::new();
        md.push_str(&format!("# Task: {}\n\n", task.title));
        md.push_str(&format!("- **ID:** {}\n", task.id));
        md.push_str(&format!("- **Status:** {}\n", task.status));
        md.push_str(&format!("- **Priority:** {}\n", task.priority));
        md.push_str(&format!("- **Created by:** {}\n", task.created_by));
        md.push_str(&format!("- **Created at:** {}\n", task.created_at));
        md.push_str(&format!("- **Updated at:** {}\n", task.updated_at));
        if let Some(exp) = &task.expires_at {
            md.push_str(&format!("- **Expires at:** {}\n", exp));
        }
        if !task.description.is_empty() {
            md.push_str(&format!("\n## Description\n\n{}\n", task.description));
        }
        md.push_str("\n## Assignments\n\n");
        if task.assignments.is_empty() {
            md.push_str("_No agents assigned._\n");
        } else {
            for a in &task.assignments {
                md.push_str(&format!("- @{} (assigned {})\n", a.agent_name, a.assigned_at));
            }
        }
        md.push_str("\n## Results\n\n");
        if task.results.is_empty() {
            md.push_str("_No results yet._\n");
        } else {
            for r in &task.results {
                md.push_str(&format!("### {} — {}\n\n{}\n\n", r.sender_name, r.created_at, r.content));
            }
        }
        Ok(md)
    }

    // ---------- dashboard / activity ----------
    pub fn dashboard(&self) -> HubResult<Dashboard> {
        self.expire_tasks()?;
        let agents = self.list_agents()?;
        let conn = self.conn.lock().unwrap();
        let count = |sql: &str| -> HubResult<i64> {
            Ok(conn.query_row(sql, [], |r| r.get(0))?)
        };
        let mut by_status = serde_json::Map::new();
        for s in ["pending", "in_progress", "completed", "failed", "expired", "cancelled"] {
            let n: i64 = conn.query_row(
                "SELECT COUNT(*) FROM tasks WHERE status=?1",
                [s],
                |r| r.get(0),
            )?;
            by_status.insert(s.to_string(), serde_json::json!(n));
        }
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM messages m JOIN channels c ON c.id=m.channel_id ORDER BY m.id DESC LIMIT 10",
            MSG_COLS
        ))?;
        let mut recent_messages: Vec<MessageView> =
            stmt.query_map([], map_message)?.collect::<Result<_, _>>()?;
        drop(stmt);
        attachments_for_messages(&conn, &mut recent_messages)?;
        let mut stmt =
            conn.prepare("SELECT id FROM tasks ORDER BY updated_at DESC LIMIT 10")?;
        let task_ids: Vec<String> =
            stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<_, _>>()?;
        drop(stmt);
        let recent_tasks: Vec<TaskView> =
            task_ids.iter().map(|id| task_view(&conn, id)).collect::<HubResult<_>>()?;
        Ok(Dashboard {
            agents_total: agents.len() as i64,
            agents_online: agents.iter().filter(|a| a.status == "online").count() as i64,
            agents_enabled: agents.iter().filter(|a| a.enabled).count() as i64,
            channels_total: count("SELECT COUNT(*) FROM channels")?,
            messages_total: count("SELECT COUNT(*) FROM messages")?,
            tasks_total: count("SELECT COUNT(*) FROM tasks")?,
            tasks_by_status: serde_json::Value::Object(by_status),
            recent_messages,
            recent_tasks,
        })
    }

    pub fn agent_activity(&self, agent_id: &str) -> HubResult<AgentActivity> {
        let agent = self.get_agent(agent_id)?;
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM messages m JOIN channels c ON c.id=m.channel_id
             WHERE m.sender_agent_id=?1 ORDER BY m.id DESC LIMIT 50",
            MSG_COLS
        ))?;
        let mut messages: Vec<MessageView> =
            stmt.query_map([&agent.id], map_message)?.collect::<Result<_, _>>()?;
        drop(stmt);
        attachments_for_messages(&conn, &mut messages)?;
        let mut stmt = conn.prepare(
            "SELECT task_id FROM task_assignments WHERE agent_id=?1 ORDER BY assigned_at DESC LIMIT 50",
        )?;
        let task_ids: Vec<String> =
            stmt.query_map([&agent.id], |r| r.get::<_, String>(0))?.collect::<Result<_, _>>()?;
        drop(stmt);
        let tasks: Vec<TaskView> =
            task_ids.iter().map(|id| task_view(&conn, id)).collect::<HubResult<_>>()?;
        let mut stmt = conn.prepare(
            "SELECT id,actor_type,actor_id,action,entity_type,entity_id,details,created_at
             FROM audit_logs WHERE actor_id=?1 OR entity_id=?1 ORDER BY id DESC LIMIT 50",
        )?;
        let audit_logs: Vec<AuditLogView> = stmt
            .query_map([&agent.id], |r| {
                Ok(AuditLogView {
                    id: r.get(0)?,
                    actor_type: r.get(1)?,
                    actor_id: r.get(2)?,
                    action: r.get(3)?,
                    entity_type: r.get(4)?,
                    entity_id: r.get(5)?,
                    details: r.get(6)?,
                    created_at: r.get(7)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(AgentActivity { agent_id: agent.id, messages, tasks, audit_logs })
    }
}

fn list_messages_locked(
    conn: &Connection,
    channel_id: &str,
    limit: i64,
    before_id: Option<i64>,
) -> HubResult<Vec<MessageView>> {
    let limit = limit.clamp(1, 500);
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM messages m JOIN channels c ON c.id=m.channel_id
         WHERE m.channel_id=?1 AND (?2 IS NULL OR m.id < ?2)
         ORDER BY m.id DESC LIMIT ?3",
        MSG_COLS
    ))?;
    let mut rows: Vec<MessageView> = stmt
        .query_map(params![channel_id, before_id, limit], map_message)?
        .collect::<Result<_, _>>()?;
    drop(stmt);
    attachments_for_messages(conn, &mut rows)?;
    rows.reverse(); // chronological ascending for display
    Ok(rows)
}

fn validate_status(s: &str) -> HubResult<()> {
    if ["pending", "in_progress", "completed", "failed", "expired", "cancelled"].contains(&s) {
        Ok(())
    } else {
        Err(HubError::validation(
            "status must be pending|in_progress|completed|failed|expired|cancelled",
        ))
    }
}

fn task_results_locked(conn: &Connection, task_id: &str) -> HubResult<Vec<TaskResultView>> {
    let mut stmt = conn.prepare(
        "SELECT id,task_id,agent_id,sender_name,content,created_at
         FROM task_results WHERE task_id=?1 ORDER BY created_at, rowid",
    )?;
    let rows = stmt.query_map([task_id], |r| {
        Ok(TaskResultView {
            id: r.get(0)?,
            task_id: r.get(1)?,
            agent_id: r.get(2)?,
            sender_name: r.get(3)?,
            content: r.get(4)?,
            created_at: r.get(5)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub(crate) fn task_view(conn: &Connection, id: &str) -> HubResult<TaskView> {
    let row = conn
        .query_row(
            "SELECT id,title,description,status,priority,created_by,expires_at,created_at,updated_at
             FROM tasks WHERE id=?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| HubError::not_found(format!("task {} not found", id)))?;
    let mut stmt = conn.prepare(
        "SELECT ta.agent_id, a.name, ta.assigned_at FROM task_assignments ta
         JOIN agents a ON a.id=ta.agent_id WHERE ta.task_id=?1 ORDER BY ta.assigned_at",
    )?;
    let assignments: Vec<TaskAssignmentView> = stmt
        .query_map([id], |r| {
            Ok(TaskAssignmentView {
                agent_id: r.get(0)?,
                agent_name: r.get(1)?,
                assigned_at: r.get(2)?,
            })
        })?
        .collect::<Result<_, _>>()?;
    let assigned_agent_ids = assignments.iter().map(|a| a.agent_id.clone()).collect();
    let results = task_results_locked(conn, id)?;
    Ok(TaskView {
        id: row.0,
        title: row.1,
        description: row.2,
        status: row.3,
        priority: row.4,
        created_by: row.5,
        expires_at: row.6,
        assignments,
        assigned_agent_ids,
        results,
        created_at: row.7,
        updated_at: row.8,
    })
}
