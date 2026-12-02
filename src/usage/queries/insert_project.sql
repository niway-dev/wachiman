insert into projects (id, repo_key, root, name, upload_id, created_at)
values (:id, :repo_key, :root, :name, :upload_id, :created_at)
on conflict do nothing
