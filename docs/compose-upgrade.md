# Keep uploads when upgrading Compose

**Do this before replacing the old container.** The database holds asset metadata. In disk mode
the files are under `/app/data/assets`. A new volume cannot recover a removed container's files.

Use the same project name, Compose files, secrets and overrides throughout. With the old
configuration, inspect the running app's mounts and record working image and font URLs.

```sh
old=$(docker compose ps -q doop)
docker inspect --format '{{range .Mounts}}{{println .Source "->" .Destination}}{{end}}' "$old"
```

- Already mounting `/app/data`? Back up that storage and keep the same source. Preserve a custom
  bind or volume in an override targeting the same path. Do not overlay it with an empty child mount.
  If you mount only a subdirectory, preserve that mount too.
- Using a bucket? Keep its configuration and backup policy. No object migration is needed.
- Files only in the container? Follow the copy procedure below. If the container has already gone,
  use your last matching backups.

## Back up with writes paused

Block incoming traffic, drain background writes and leave PostgreSQL running. Use a new,
private backup directory outside the build context. Run the following blocks in the same
noninteractive shell with error checking enabled. Stop on any failure.

First check whether the old installation has local data. Doop creates the asset directory on
first write. Only if you have confirmed that no files were ever stored locally (for example,
a bucket-only install with no other app data) may you skip the file manifest, archive and
restore steps. Still back up the database. If you expect files and cannot read them, stop.
Do not start the new app until you locate the originals or a verified backup.

```sh
set -eu
umask 077
mkdir ../doop-backup
manifest='cd /app/data && find . -type f -exec sha256sum {} +'
docker exec "$old" sh -ec "$manifest" > ../doop-backup/source.raw
test -s ../doop-backup/source.raw
LC_ALL=C sort ../doop-backup/source.raw > ../doop-backup/expected
docker compose stop doop
docker compose exec -T db pg_dump -U doop -Fc doop > ../doop-backup/db.dump
docker cp -a "$old:/app/data/." - > ../doop-backup/data.tar
```

Use your own database and role if customized. Keep the old configuration and image. Test the
backups in a separate project with empty storage. Restore the database into a fresh empty database
with `docker compose exec -T db pg_restore -U doop -d doop --exit-on-error < ../doop-backup/db.dump`
and restore the files as below. Do not restore over a running installation.

## Populate the volume before starting the updated app

Switch to the updated Compose file. Check `docker compose config` privately (it can show secrets).
Confirm the project name, unchanged database volume and effective source for `/app/data`.
For existing mounts, verify the files in place and skip extraction. For an unmounted install,
build the new image and use a one-off container to populate the empty volume.

```sh
docker compose build doop
docker compose run --rm --no-deps -T --entrypoint sh doop -ec '
  cd /app/data
  contents=$(ls -A)
  test -z "$contents"
  tar -xpf -
' < ../doop-backup/data.tar
```

Compare counts and SHA-256 checksums before replacing the stopped container. Both manifests
must match the original, including the known image and font paths from your recorded URLs.
Check ownership against `tar -tvf ../doop-backup/data.tar` and ensure the app user
can read and write the restored directory. The stock image runs as root.

```sh
# On a Linux host with GNU coreutils
mkdir ../doop-backup/files
tar -xf ../doop-backup/data.tar -C ../doop-backup/files
(cd ../doop-backup/files && find . -type f -exec sha256sum {} +) > ../doop-backup/backup.raw
LC_ALL=C sort ../doop-backup/backup.raw > ../doop-backup/backup
diff ../doop-backup/expected ../doop-backup/backup
docker compose run --rm --no-deps -T --entrypoint sh doop -ec "$manifest" > ../doop-backup/target.raw
LC_ALL=C sort ../doop-backup/target.raw > ../doop-backup/actual
wc -l ../doop-backup/expected ../doop-backup/actual
diff ../doop-backup/expected ../doop-backup/actual
```

On any mismatch, leave the old container intact and investigate. Only after verification, run
`docker compose up -d`. Wait for `/healthz`, fetch the recorded URLs directly with an uncached
client and compare status, content type and bytes. Upload and fetch a new file before reopening
traffic. Keep the backups for rollback and schedule regular backups of both stores.
