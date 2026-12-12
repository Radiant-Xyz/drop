# CLI (`downpour`)

The cli way to access Drop. Used for admin tasks that require local access, like uploading game content.

## Multipart CAS archives

In the game editor, select every part of one archive together. Drop orders the
parts numerically and groups independent archives into separate jobs. Configure
each job before adding it to the queue. One job uploads and ingests at a time;
progress appears in the notifications menu. Track and tag settings are saved with
the staged archive for resuming. Selecting a track adds membership only; enable
**Set as the track’s active version** explicitly to move its head. New tracks
require an initial active version, so creation also requires that choice. To resume, select all original parts again
with their original names and sizes.

Supported multipart names include `game.part1.rar`, `game.part2.rar`; legacy
`game.rar`, `game.r00`, `game.r01`; and byte-split archives such as
`game.7z.001`, `game.7z.002` or `game.zip.001`, `game.zip.002`. Encrypted ZIPs support traditional ZipCrypto and WinZip AES. Enter the password
per job; it stays in memory and must be entered again after a reload. A wrong
password preserves the staged archive for retry. Password-protected RAR/7z and
native ZIP `.z01` volumes are not supported. Missing or corrupt
volumes fail ingestion; uploaded parts remain available for retry. Decoding also
follows the installed libarchive's capabilities: some older RAR4 multipart sets
report a CRC error with libarchive 3.6.2/3.7.2, including through its native C API.
Those sets are rejected with checksum validation intact; RAR5 multipart and solid
archives are covered by the regression suite.

For local ingestion, pass the first part as the source and each remaining part
in numeric order using repeated `--volume` arguments:

```sh
downpour cas ingest game.part1.rar --volume game.part2.rar --volume game.part3.rar --store ./cas
```

## ZIP passwords with the CLI

Use `--password-stdin` to read one JSON string from stdin. JSON preserves leading
and trailing whitespace, Unicode, and embedded newlines. The decoded value is
limited to 4096 UTF-8 bytes. Do not put passwords in arguments or environment
variables. For example, Python can prompt without echoing the password:

```sh
python3 -c 'import getpass,json,sys; json.dump(getpass.getpass("ZIP password: "), sys.stdout)' | downpour cas ingest game.zip --password-stdin --store ./cas
```

The CLI's explicit `--track` option still advances a track; omit it when no head
change is intended. Web uploads expose promotion as a separate, default-off
choice alongside track membership.
