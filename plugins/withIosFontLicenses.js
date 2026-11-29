const { IOSConfig, withXcodeProject } = require('expo/config-plugins');
const { join, relative } = require('node:path');

module.exports = config => withXcodeProject(config, mod => {
  const { projectRoot, platformProjectRoot } = mod.modRequest;
  const project = mod.modResults;
  const notice = join(projectRoot, 'assets/fonts/PuptimeFontLicenses.txt');

  IOSConfig.XcodeUtils.ensureGroupRecursively(project, 'Resources');
  IOSConfig.XcodeUtils.addResourceFileToGroup({
    filepath: relative(platformProjectRoot, notice),
    groupName: 'Resources',
    project,
    isBuildFile: true,
  });
  return mod;
});
