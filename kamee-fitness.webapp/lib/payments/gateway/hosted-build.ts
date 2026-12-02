export const HOSTED_GATEWAY_MODE = 'hosted-retained-test-v1';
export const HOSTED_GATEWAY_SITE_ID = '731e6d27-c805-4b18-aecf-2323dc01aab7';
export const HOSTED_GATEWAY_SUPABASE_URL = 'https://ywkqixaobbjxdncvnqav.supabase.co';
export const HOSTED_GATEWAY_RETURN_ORIGIN = 'https://kamee.fit';

type NetlifyBuild = {
  netlify?: string;
  context?: string;
  siteId?: string;
  supabaseUrl?: string;
};

/** The build marker contains no credentials. Runtime activation is a separate gate. */
export function hostedGatewayBuildExposure({ netlify, context, siteId, supabaseUrl }: NetlifyBuild): 'true' | 'false' {
  return netlify === 'true' && context === 'production' && siteId === HOSTED_GATEWAY_SITE_ID &&
    supabaseUrl === HOSTED_GATEWAY_SUPABASE_URL ? 'true' : 'false';
}
