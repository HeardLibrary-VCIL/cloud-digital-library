import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import demoSite from '../examples/demo.site.json' with { type: 'json' };
import { SiteFile } from '../src/config/site.js';
import { FIXTURES } from './fake-api.js';
import { axeViolations, renderSite } from './render.js';

const SITE = SiteFile.parse({
  about: {
    title: 'About the collections',
    body: ['The lead paragraph.', 'A second paragraph.'],
    sections: [{ heading: 'Using these images', body: ['Each item shows its rights.'] }],
    fileSetId: FIXTURES.workBook.representativeFileSetId,
  },
  contact: {
    name: 'Special Collections & Archives',
    email: 'library@example.org',
    phone: '+1 303 555 0100',
    address: ['1720 Pleasant St', 'Boulder, CO 80309'],
    hours: 'Reading room: Mon–Fri, 10 am – 5 pm',
  },
});

describe('the about page', () => {
  it('shows the about text and sections from site.json', async () => {
    renderSite('/about', { site: SITE });
    expect(screen.getByRole('heading', { level: 1, name: 'About the collections' })).toBeVisible();
    expect(screen.getByText('The lead paragraph.')).toBeVisible();
    expect(screen.getByText('A second paragraph.')).toBeVisible();
    expect(screen.getByRole('heading', { level: 2, name: 'Using these images' })).toBeVisible();
    expect(screen.getByText('Each item shows its rights.')).toBeVisible();
    expect(document.title).toBe('About the collections · Cloud Digital Library');
    expect(await axeViolations()).toEqual([]);
  });

  it('has the contact card, a mail link and no form', () => {
    renderSite('/about', { site: SITE });
    const contact = screen.getByRole('region', { name: 'Contact us' });
    expect(contact).toHaveAttribute('id', 'contact');
    expect(within(contact).getByText('Special Collections & Archives')).toBeVisible();
    expect(within(contact).getByRole('link', { name: 'library@example.org' })).toHaveAttribute(
      'href',
      'mailto:library@example.org',
    );
    expect(within(contact).getByRole('link', { name: '+1 303 555 0100' })).toHaveAttribute(
      'href',
      'tel:+13035550100',
    );
    expect(within(contact).getByText('Boulder, CO 80309')).toBeVisible();
    expect(within(contact).getByText('Reading room: Mon–Fri, 10 am – 5 pm')).toBeVisible();
    expect(document.querySelector('form:not([role="search"])')).toBeNull();
  });

  it('points developers at this deployment’s Public API and IIIF collections', async () => {
    renderSite('/about');
    const developers = screen.getByRole('region', { name: 'For developers' });
    expect(developers).toHaveAttribute('id', 'developers');
    expect(within(developers).getByRole('link', { name: /Public API/ })).toHaveAttribute(
      'href',
      'https://api.example.org/api/v1/search',
    );
    const first = FIXTURES.collections.items[0];
    const iiif = within(developers).getByRole('link', { name: /IIIF collections/ });
    // The collections list until the first collection is known.
    await waitFor(() => {
      expect(iiif).toHaveAttribute(
        'href',
        `https://api.example.org/api/v1/iiif/collections/${first?.id ?? ''}`,
      );
    });
  });

  it('falls back to the description and leaves out an empty contact card', () => {
    renderSite('/about');
    expect(
      screen.getByRole('heading', { level: 1, name: 'About Cloud Digital Library' }),
    ).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Contact us' })).toBeNull();
  });

  it('accepts the demo deployment’s site.json', () => {
    expect(SiteFile.safeParse(demoSite).success).toBe(true);
  });
});
