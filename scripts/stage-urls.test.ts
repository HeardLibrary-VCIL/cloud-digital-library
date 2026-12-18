import { describe, expect, it } from 'vitest';
import { formatUrls, stageUrls } from './stage-urls.js';

const HOST = 'https://d111111abcdef8.cloudfront.net';
const EDGE = {
  AdminUiUrl: `${HOST}/`,
  PublicApiBaseUrl: `${HOST}/api/v1`,
  IiifPresentationBaseUrl: `${HOST}/api/v1/iiif`,
  IiifImageBaseUrl: `${HOST}/iiif/3`,
  AdminApiBaseUrl: `${HOST}/api/admin/v1`,
  CognitoDomainUrl: 'https://cdl-demo-123456789012.auth.us-east-1.amazoncognito.com',
};
const SITE = { PublicSiteUrl: 'https://site.example.org/', PublicSiteApiBaseUrl: `${HOST}/api/v1` };

describe('npm run urls', () => {
  it("lists the stage's URLs from its Edge and PublicSite outputs", () => {
    expect(formatUrls(stageUrls('demo', EDGE, SITE))).toBe(
      [
        `Staff UI             ${HOST}/`,
        'Public site          https://site.example.org/',
        `Public API           ${HOST}/api/v1`,
        `IIIF Presentation 3  ${HOST}/api/v1/iiif`,
        `IIIF Image API 3     ${HOST}/iiif/3`,
        `Admin API            ${HOST}/api/admin/v1`,
        'Sign-in (Cognito)    https://cdl-demo-123456789012.auth.us-east-1.amazoncognito.com',
      ].join('\n'),
    );
  });

  it('names the stack and output of what is not deployed', () => {
    const older: Record<string, string> = { ...EDGE };
    delete older['AdminApiBaseUrl'];
    const urls = stageUrls('dev-x', older, undefined);
    expect(urls.find((u) => u.key === 'publicSite')).toMatchObject({
      url: undefined,
      source: 'Cdl-dev-x-PublicSite output PublicSiteUrl',
    });
    expect(formatUrls(urls)).toContain(
      'Admin API            (not deployed yet: Cdl-dev-x-Edge output AdminApiBaseUrl)',
    );
  });

  it("shows the public site's API when it is not the stage's own", () => {
    const other = { ...SITE, PublicSiteApiBaseUrl: 'https://api.example.org/api/v1' };
    expect(
      stageUrls('demo', EDGE, other)
        .slice(1, 4)
        .map((u) => u.key),
    ).toEqual(['publicSite', 'publicSiteApi', 'publicApi']);
  });
});
