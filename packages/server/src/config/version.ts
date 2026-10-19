// Version reported by /healthz, GET /api/public/info and BootInfo. The repository has no release
// process yet; LABTEX_VERSION (set by the deploy scripts, e.g. to a git describe) overrides the default.
export const VERSION: string = process.env.LABTEX_VERSION || '0.1.0-dev';
