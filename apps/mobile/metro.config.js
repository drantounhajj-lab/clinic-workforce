// Lets the app use the shared packages in ../../packages (rules, time clock)
// without publishing them. The mobile app keeps its own node_modules.
const { getDefaultConfig } = require("expo/metro-config");
const path = require("path");

const projectRoot = __dirname;
const repoRoot = path.resolve(projectRoot, "../..");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [path.join(repoRoot, "packages")];
config.resolver.nodeModulesPaths = [path.join(projectRoot, "node_modules")];
config.resolver.extraNodeModules = {
  "@clinic-workforce/rules": path.join(repoRoot, "packages/rules/src"),
  "@clinic-workforce/timeclock": path.join(repoRoot, "packages/timeclock/src"),
};

// Browser tests only (E2E_SHIMS=1): the web build gets a stand-in for modules that have no web version.
if (process.env.E2E_SHIMS === "1") {
  const shims = path.join(repoRoot, "e2e/shims");
  config.watchFolders.push(shims);
  const resolve = config.resolver.resolveRequest;
  config.resolver.resolveRequest = (context, moduleName, platform) =>
    platform === "web" && moduleName === "expo-secure-store"
      ? { type: "sourceFile", filePath: path.join(shims, "expo-secure-store.js") }
      : (resolve ?? context.resolveRequest)(context, moduleName, platform);
}

module.exports = config;
