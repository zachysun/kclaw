import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    // Test runs start real daemons, either directly or through the built CLI.
    // Binding every daemon to the test process makes it leave when the run does, however the run ends.
    // The variable travels through CLI children by ordinary environment inheritance, so no test needs to set it.
    env: { KCLAW_DAEMON_DIE_WITH_PID: String(process.pid) },
  },
})
