# One-off scripts

Remediations, migrations, and debugging helpers that were run by hand against real data. They are not scheduled and are not part of the API or cron images' entry points.

Run them from `python/` as modules so `utils` resolves:

```
uv run python -m oneoff.migrate_drive
```

- `migrate_drive.py`: copy Shared Drive files owned by an external user into the Shared Drive and replace shortcuts with the real files.
- `requeue_unmatched_dds.py`: add client-less DDS requests for DDS faxes that never got one (dry run by default).
- `debug_orientation.py`: show how page rotation is decided for a Drive PDF, and optionally push a corrected file.

Each script's module docstring describes what it does and whether it defaults to a dry run.
