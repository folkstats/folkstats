# Folkstats command line

Use `folkstats --version` for the installed version without a
network request. `folkstats --help` lists the commands.
`folkstats validate` checks a local `metrics.config.json` offline.
The `molted-metrics` alias runs the same executable.

This package ships the executable. It requires Node 26.14.0.
Local Docker setup requires a trusted checkout of the matching version.
Use `setup --existing` only with the operator's approved server.
Keep credentials out of arguments, project files and logs.
