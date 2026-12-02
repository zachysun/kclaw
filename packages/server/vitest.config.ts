import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    // Test runs start real daemons through the bin entry.
    // Binding every daemon to the test process makes it leave when the run does, however the run ends.
    env: { KCLAW_DAEMON_DIE_WITH_PID: String(process.pid) },
  },
})
