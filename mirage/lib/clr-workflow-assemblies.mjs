import { nugetPackageFiles } from './clr-nuget.mjs';

// Windows already has Windows Workflow Foundation. CoreWF supplies its System.Activities implementation on .NET.
export function workflowAssemblies() {
  const version = '9.0.2.60'; // NOSONAR: pinned Microsoft.CrmSdk.Workflow package version
  const sdk = nugetPackageFiles('Microsoft.CrmSdk.Workflow', version, ['lib/net462/Microsoft.Xrm.Sdk.Workflow.dll']);
  return process.platform === 'win32'
    ? sdk
    : [
        ...sdk,
        ...nugetPackageFiles('UiPath.Workflow.Runtime', '6.0.3', [
          'lib/net6.0/System.Activities.dll',
          'lib/net6.0/System.Xaml.dll',
        ]),
      ];
}
