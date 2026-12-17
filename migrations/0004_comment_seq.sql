ALTER TABLE tree ADD COLUMN comment_seq INTEGER NOT NULL DEFAULT 0;
UPDATE tree SET comment_seq = COALESCE((SELECT MAX(seq) FROM comment WHERE comment.tree_id = tree.id), 0);
