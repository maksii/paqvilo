// The process that builds one `dotnetBuilds` entry before a start (buildSteps in launch-settings.mjs). Its argument is the
// resolved definition, so that it builds what the start read, also with --repo. Its output goes to the startup log.
import { buildDotnetDefinitions } from './dotnet-project-build.mjs';
import { buildLines, buildProgress } from './dotnet-build-text.mjs';

try {
  const report = await buildDotnetDefinitions([JSON.parse(process.argv[2])], {
    onProgress: (event) => console.log(buildProgress(event)),
  });
  for (const line of buildLines(report)) console.log(line);
  process.exitCode = report.builds.every(({ status }) => status !== 'failed') ? 0 : 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
