-- v0.4.1: lockout brute-force PIN dashboard per IP.
CREATE TABLE IF NOT EXISTS pin_attempts (
    ip TEXT PRIMARY KEY,
    failures INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);
