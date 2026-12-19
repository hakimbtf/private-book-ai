ALTER TABLE chats ADD COLUMN encryption_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN encryption_salt TEXT;
ALTER TABLE chats ADD COLUMN pdf_encryption_iv TEXT;
ALTER TABLE chats ADD COLUMN encrypted_messages_json TEXT;
