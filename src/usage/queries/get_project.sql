select id, repo_key, root, group_name, name, upload_id, created_at
from projects
where repo_key = :repo_key and root = :root
