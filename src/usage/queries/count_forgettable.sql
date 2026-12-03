with input as (select :repo_key::text as repo_key)
select
  (select count(*) from runs where project_id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)) as runs,
  (select count(*) from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key) as projects
