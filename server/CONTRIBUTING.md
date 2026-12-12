# Contributing

Check out our contributing guidelines on our developer docs: [https://developer.droposs.org/contributing](https://developer.droposs.org/contributing).

## Production web checks

Nuxt's experimental build cache is disabled: restoring cached client and SSR
artifacts can omit the global CSS entry while the client manifest assumes inline
styles. Run typechecks before the production build and test the actual output:

```sh
node scripts/smoke/web.mjs http://localhost:3000
```

This read-only check verifies sign-in styling, local assets, anonymous API denial,
and rejection of invalid client credentials without server errors.
