import { nugetPackageFiles } from './clr-nuget.mjs';
import { clrRuntime } from './clr-toolchain.mjs';

// Only .NET Framework supplies Windows Workflow Foundation. Modern .NET uses CoreWF on every platform.
export function workflowAssemblies() {
  const version = '9.0.2.60'; // NOSONAR: pinned Microsoft.CrmSdk.Workflow package version
  const sdk = nugetPackageFiles('Microsoft.CrmSdk.Workflow', version, ['lib/net462/Microsoft.Xrm.Sdk.Workflow.dll']);
  return clrRuntime() === 'netfx'
    ? sdk
    : [
        ...sdk,
        ...nugetPackageFiles('UiPath.Workflow.Runtime', '6.0.3', [
          'lib/net6.0/System.Activities.dll',
          'lib/net6.0/System.Xaml.dll',
        ]),
      ];
}
