# [`pi`](https://pi.dev/) config

these configs also need the `~/.agents/` folder (for skills + system instructions) (currently private).

Run `npm ci` to install extensions' deps.

> [!TIP]
> **Local Extension Dependencies**
>
> Local extensions (in [`agent/extensions/`](agent/extensions/)) can have npm dependencies.
> To allow one `npm ci` from root to manage all extensions, each
> is to be configured as a workspace in the root [`package.json`](package.json).
>
> Dependency-less extensions don't need manifests or workspace entires.
