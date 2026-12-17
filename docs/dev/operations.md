# Operation Lifecycle

Mirror operations go through this lifecycle:

1. **Start**: The server validates the config file exists, creates/validates the mirror destination directory (checking write permissions), saves an `OperationRecord` JSON file, and spawns `oc-mirror --v2` as a child process.

2. **Running**: stdout and stderr are piped to a log file. The server tracks the child process by operation ID. The frontend can connect to an SSE endpoint to stream logs in real time.

3. **Completion**: On process exit, the server determines the final status by checking the exit code and scanning logs for error markers (`[ERROR]`, `error:`). It extracts the first error line as the error message for failed operations.

4. **Stop**: A stop request sends SIGTERM to the child process, with a 5-second fallback to SIGKILL. The operation is marked as "stopped" rather than "failed".

Operations persist as individual JSON files. On container restart, if no mirror files exist anywhere under `data/mirrors/` (an empty `default` directory does not count), stale operation history and logs are automatically cleaned up.

Each run's destination is `data/mirrors/<operation-uuid>/`, created before `oc-mirror` starts (the UUID is the same id used for the operation record and logs). oc-mirror writes the tar archive(s) and the `working-dir` (manifests, logs) into that folder; a failed or stopped run typically has a `working-dir` but no tar, which is expected, not an error. A per-run folder exists because oc-mirror v2 deletes every `mirror_*.tar` already in its destination at the start of a run, so reusing a shared folder would destroy the previous run's archive. `GET /api/operations/:id/artifacts` lists what oc-mirror actually wrote; nothing is fabricated when files are absent. Deleting an operation removes its JSON record and GUI log, and recursively deletes `data/mirrors/<operation-uuid>/` only when the operation's `mirrorDestination` resolves to exactly that UUID path — never the shared `default` folder.
