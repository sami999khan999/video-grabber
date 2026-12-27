-- Downloads are counted per day, file and version: nothing about who made them
CREATE TABLE downloads (
  day TEXT NOT NULL,
  what TEXT NOT NULL,
  version TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, what, version)
);
-- Left voluntarily before a download
CREATE TABLE emails (
  email TEXT PRIMARY KEY,
  what TEXT NOT NULL,
  added TEXT NOT NULL
);
