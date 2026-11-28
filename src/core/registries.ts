/**
 * Package registries agents may download from, for any kind of project: JavaScript, Python (PyPI, conda, bioconda,
 * conda-forge), R (CRAN, Bioconductor), Rust, Go, Ruby and Julia. Never a git host: a push can't leave the machine.
 */
export const PACKAGE_REGISTRIES = [
  'registry.npmjs.org', '*.npmjs.org', 'registry.yarnpkg.com',
  'pypi.org', 'files.pythonhosted.org',
  'conda.anaconda.org', 'repo.anaconda.com', 'anaconda.org',
  'cloud.r-project.org', 'cran.r-project.org', 'bioconductor.org', '*.bioconductor.org',
  'crates.io', 'static.crates.io', 'index.crates.io',
  'proxy.golang.org', 'sum.golang.org',
  'rubygems.org', 'index.rubygems.org',
  'pkg.julialang.org',
];

/** Dev services tools reach while installing or building (Expo resolves package versions with its API). */
export const DEV_HOSTS = ['api.expo.dev', 'exp.host', 'u.expo.dev', 'cdn.playwright.dev', 'playwright.download.prss.microsoft.com', 'playwright.azureedge.net'];
