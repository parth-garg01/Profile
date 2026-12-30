# Security

Report a security problem through the email address on [parth01.xyz](https://parth01.xyz).

## Release checks

`scripts/check-security.mjs` runs in two places. The Netlify build runs it against `dist/`, and a failure stops the deploy. After each deploy, run it against the live site too:

```bash
npm run test:security -- https://parth01.xyz
```

That covers the headers, HTTPS redirect, 404 status, exposed files, certificate, old TLS versions, SPF and DMARC.

## Where each setting lives

- Response headers, including the CSP: `public/_headers`
- Unknown paths: `404.html`. Do not add a catch-all redirect, because every URL would return 200 again.
- Certificate, TLS versions and HTTPS redirect: Netlify
- SPF and DMARC: the DNS zone for `parth01.xyz` at topdns.com

The CSP blocks inline scripts and `style` attributes in HTML. Google Analytics is the only outside service it allows. If you add another one, add its origin to the CSP in the same change.

## Email DNS

The domain's mail servers are at topdns.com, and no other sending service is known. The target records are:

| Name | Type | Value |
|---|---|---|
| `parth01.xyz` | TXT | `v=spf1 include:spf1.topdns.com include:spf2.topdns.com -all` |
| `_dmarc.parth01.xyz` | TXT | `v=DMARC1; p=quarantine; rua=mailto:<report mailbox>` |

As of 30 December 2026 neither is in place: SPF ends in `?all` and there is no DMARC record. If the domain starts sending mail through another service, add it to SPF and turn on DKIM there first.

## Exceptions

None.
