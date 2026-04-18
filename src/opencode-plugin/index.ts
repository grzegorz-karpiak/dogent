import { Plugin } from "@opencode/plugin";
import { handlePermissionEvent } from "./hook.js";

export default Plugin.define({
  id: "dogent",
  async setup(ctx) {
    const registration = await ctx.permission.hook("evaluate", (event) => {
      handlePermissionEvent(event, ctx.location.directory);
    });
    return async () => {
      await registration.dispose();
    };
  },
});
