// The parts of Playwright that `paqvilo/mirage/acceptance` and `paqvilo/mirage/testing` take and return. They are
// written down here instead of imported: the classes of two Playwright versions are not assignable to each other, so a
// project with another version than Paqvilo's could not pass its own objects. The types of every version fit these.

interface ResponseLike {
  ok(): boolean;
  status(): number;
  json(): Promise<any>;
  text(): Promise<string>;
}
/** A browser context whose request client shares its cookies. */
export interface RequestContextLike {
  readonly request: { post(url: string, options?: any): Promise<ResponseLike> };
}
export interface BrowserLike {
  newContext(options?: any): Promise<any>;
}
export interface BrowserContextLike extends RequestContextLike {
  pages(): any[];
  newPage(): Promise<any>;
  newCDPSession(page: any): Promise<any>;
  addCookies(cookies: any): Promise<void>;
  addInitScript(script: any, arg?: any): Promise<any>;
  route(url: any, handler: any, options?: any): Promise<any>;
}
export interface PageLike {
  context(): any;
  mainFrame(): any;
  frames(): any[];
  isClosed(): boolean;
  url(): string;
}
/** A page or a frame. */
export interface FrameLike {
  locator(selector: string, options?: any): any;
  frameLocator(selector: string): any;
  evaluate(pageFunction: any, arg?: any): Promise<any>;
  url(): string;
}

interface Size {
  width: number;
  height: number;
}
interface Credentials {
  username: string;
  password: string;
  origin?: string;
  send?: 'unauthorized' | 'always';
}
/** What Playwright launches a browser and a persistent context with. */
export interface BrowserLaunchOptions {
  acceptDownloads?: boolean;
  args?: string[];
  artifactsDir?: string;
  baseURL?: string;
  bypassCSP?: boolean;
  channel?: string;
  chromiumSandbox?: boolean;
  /** `cert`, `key` and `pfx` are a Node.js `Buffer`. */
  clientCertificates?: {
    origin: string;
    certPath?: string;
    cert?: any;
    keyPath?: string;
    key?: any;
    pfxPath?: string;
    pfx?: any;
    passphrase?: string;
  }[];
  colorScheme?: null | 'light' | 'dark' | 'no-preference';
  contrast?: null | 'no-preference' | 'more';
  /** Part of every device descriptor of Playwright. It has no effect: `channel` selects the browser. */
  defaultBrowserType?: 'chromium' | 'firefox' | 'webkit';
  deviceScaleFactor?: number;
  downloadsPath?: string;
  env?: Record<string, string | undefined>;
  executablePath?: string;
  extraHTTPHeaders?: Record<string, string>;
  firefoxUserPrefs?: Record<string, string | number | boolean>;
  forcedColors?: null | 'active' | 'none';
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  handleSIGHUP?: boolean;
  handleSIGINT?: boolean;
  handleSIGTERM?: boolean;
  hasTouch?: boolean;
  headless?: boolean;
  httpCredentials?: Credentials | Credentials[];
  ignoreDefaultArgs?: boolean | string[];
  ignoreHTTPSErrors?: boolean;
  isMobile?: boolean;
  javaScriptEnabled?: boolean;
  locale?: string;
  locateOnlyVisible?: boolean;
  logger?: any;
  offline?: boolean;
  permissions?: string[];
  proxy?: { server: string; bypass?: string; username?: string; password?: string };
  recordHar?: {
    path: string;
    omitContent?: boolean;
    content?: 'omit' | 'embed' | 'attach';
    mode?: 'full' | 'minimal';
    urlFilter?: string | RegExp;
  };
  recordVideo?: { dir?: string; size?: Size; fps?: number; showActions?: any };
  reducedMotion?: null | 'reduce' | 'no-preference';
  screen?: Size;
  serviceWorkers?: 'allow' | 'block';
  slowMo?: number;
  strictSelectors?: boolean;
  timeout?: number;
  timezoneId?: string;
  tracesDir?: string;
  userAgent?: string;
  viewport?: null | Size;
}

// Keeps the helper types above private to this file.
export {};
