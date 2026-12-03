with input as (select :repo_key::text as repo_key)
delete from runs
where project_id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)
