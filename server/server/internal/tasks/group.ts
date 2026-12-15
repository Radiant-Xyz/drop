export const taskGroups = {
  "cleanup:invitations": {
    concurrency: false,
  },
  "cleanup:objects": {
    concurrency: false,
  },
  "cleanup:sessions": {
    concurrency: false,
  },
  "check:update": {
    concurrency: false,
  },
  "import:game": {
    concurrency: true,
  },
  "import:version": {
    concurrency: true,
  },
  "import:check-integrity": {
    concurrency: false,
  },
  "metadata:launchbox-index": {
    concurrency: false,
  },
  "cas:ingest": {
    concurrency: true,
  },
  "cas:verify": {
    concurrency: false,
  },
  "cas:gc": {
    concurrency: false,
  },
  "cas:repack": {
    concurrency: false,
  },
} as const;

export type TaskGroup = keyof typeof taskGroups;
