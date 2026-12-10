// The caller's environment without its GIT_ variables, for the git that the tests run. A pre-commit hook sets
// GIT_INDEX_FILE, and a shell can export GIT_DIR or GIT_WORK_TREE, each of which points git at another repository.
// GIT_CONFIG_* adds config to every call. Without them, git finds the repository from the folder that it runs in.
export const withoutGitVariables = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')))
