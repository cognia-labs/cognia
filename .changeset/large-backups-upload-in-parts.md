---
"cognia-next": patch
---

Server backups: an archive over 1 GiB is now uploaded to the object store in parts, so a backup larger than a single upload allows (5 GB on S3) is stored, and a dropped connection repeats one part and not the whole archive.
