-- Matching looks up a file's ISBN and counts other releases sharing each candidate's ISBN.
-- Publishers can reuse an ISBN. Keep all occurrences and omit unknown values.
CREATE INDEX releases_isbn13 ON releases(isbn13) WHERE isbn13 IS NOT NULL;
