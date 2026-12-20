import { assertFileConfigMode } from "@copilot-api/runtime/config/shared-config-context"
import { defineCommand } from "citty"

import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import { saveProviderManagementConfig } from "@copilot-api/runtime/config/provider-management"

function providerStateCommand(enabled: boolean) {
  return defineCommand({
    meta: {
      description: `${enabled ? "Enable" : "Disable"} a configured provider`,
    },
    args: {
      name: {
        type: "positional",
        required: true,
        description: "Provider name",
      },
    },
    async run({ args }) {
      try {
        await withConfigMutation(() =>
          saveProviderManagementConfig({
            providers: { [args.name]: { enabled } },
          }),
        )
        process.stdout.write(
          `Provider '${args.name}' ${enabled ? "enabled" : "disabled"}. Restart the running server to apply the change.\n`,
        )
      } catch (error) {
        process.stderr.write(
          `${error instanceof Error ? error.message : String(error)}\n`,
        )
        process.exitCode = 1
      }
    },
  })
}

export const provider = defineCommand({
  setup: assertFileConfigMode,
  meta: { name: "provider", description: "Manage configured providers" },
  subCommands: {
    enable: providerStateCommand(true),
    disable: providerStateCommand(false),
  },
})
