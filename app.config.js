module.exports = ({ config }) => {
  if (process.env.PUPTIME_PLAY_BUILD !== '1') return config;

  return {
    ...config,
    // Keep the legacy sign-in callback exclusive to legacy installations.
    scheme: undefined,
    ios: { ...config.ios, scheme: config.scheme },
    android: {
      ...config.android,
      package: 'org.puptime',
      scheme: 'org.puptime',
      intentFilters: [
        ...(config.android.intentFilters ?? []),
        {
          action: 'VIEW',
          category: ['BROWSABLE', 'DEFAULT'],
          data: [{ scheme: 'puptime', host: 'care' }, { scheme: 'puptime', host: 'home' }],
        },
      ],
    },
  };
};
