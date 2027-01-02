// The hint of `mirage inspect` for plug-in assemblies whose code can call a service over HTTP. It rests on the type
// references of the assembly alone, so it cannot tell which type calls, nor whether a call is ever reached.
import { stepTypeName } from './solution-assembly-content.mjs';

/** One finding for each registered assembly that refers to an HTTP client type of .NET. */
export function pluginHttpHints(plugins) {
  return (plugins?.assemblies ?? [])
    .filter((assembly) => assembly.httpTypes?.length)
    .map((assembly) => {
      const steps = (plugins.steps ?? []).filter((step) => step.assemblyId === assembly.id);
      const types = [...new Set(steps.map(stepTypeName).filter(Boolean))];
      const uses = types.length ? ` Its steps use ${types.join(', ')}.` : ' No step is registered for it.';
      return {
        code: 'PLUGIN_ASSEMBLY_HTTP_REFERENCE',
        severity: 'info',
        assemblyId: assembly.id,
        sourceFile: assembly.sourceFile ?? null,
        httpTypes: assembly.httpTypes,
        stepIds: steps.map((step) => step.id),
        message:
          `The plug-in assembly ${assembly.name} refers to ${assembly.httpTypes.join(', ')}, so its code may call a service over HTTP.${uses} ` +
          'This is a hint from the type references: a call can sit in a branch that never runs, or in a type that no step uses. ' +
          'Before you test these steps, send their addresses to a local service with pluginOutbound.',
      };
    });
}
