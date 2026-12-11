export function platformStylesStatus(profile) {
  return profile?.platformStyles ?? { mode: 'placeholder', structuralDefault: true, missingHeadStylesheets: [] };
}

export function formStyleDiagnostics(html, profile) {
  if (!/crmEntityFormView|<!--pp-native-form-->/.test(html)) return [];
  const status = platformStylesStatus(profile);
  return status.mode === 'captured'
    ? []
    : [
        {
          code: 'PLATFORM_STYLES_PLACEHOLDER',
          severity: 'warning',
          message:
            'Platform stylesheets use local structural form rules. Form sizing can differ where those rules overlap authored styles. Use paqvilo mirage capture-shell to capture the site styles.',
        },
      ];
}
