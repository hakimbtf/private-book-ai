CREATE TABLE IF NOT EXISTS general_chats (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS general_messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (chat_id) REFERENCES general_chats(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_general_chats_user_updated ON general_chats(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_general_messages_chat_created ON general_messages(chat_id, created_at ASC);
