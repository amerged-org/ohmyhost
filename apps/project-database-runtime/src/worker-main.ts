export {
  ProjectDatabaseService,
  ProjectDatabaseAdmin,
  ProjectDatabaseEnvironment,
  ProjectDatabaseQa,
  ProjectDatabasePreview,
  ProjectDatabaseLocalBridge,
} from "./worker-service.js";

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
