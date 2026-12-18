ALTER TABLE chats ADD COLUMN pdf_key TEXT;
CREATE INDEX IF NOT EXISTS idx_chats_pdf_key ON chats(pdf_key);
