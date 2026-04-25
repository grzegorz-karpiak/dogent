import { Plugin } from "@opencode/plugin";
import { handleExecuteBeforeEvent, handlePermissionEvent } from "./hook.js";

export default Plugin.define({
  id: "dogent",
  async setup(ctx) {
    const permissionRegistration = await ctx.permission.hook("evaluate", (event) => {
      handlePermissionEvent(event, ctx.location.directory);
    });
    const toolRegistration = await ctx.tool.hook("execute.before", async (event) => {
      await handleExecuteBeforeEvent(event, {
        locationDirectory: ctx.location.directory,
        getAgent: (agentID) => ctx.agent.get({ agentID: agentID as never }),
        getSession: (sessionID) =>
          ctx.session.get({ sessionID: sessionID as never }),
      });
    });
    return async () => {
      await permissionRegistration.dispose();
      await toolRegistration.dispose();
    };
  },
});
