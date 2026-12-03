insert into machines (id, created_at, os, arch, cpu, memory_gb)
values (:id, :created_at, :os, :arch, :cpu, :memory_gb)
on conflict do nothing
