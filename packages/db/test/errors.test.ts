import { describe, expect, it } from 'vitest';
import { postgresErrorOf } from '../src/errors.js';

describe('postgresErrorOf', () => {
  it('reads code and constraint from a driver error (PGlite, node-postgres)', () => {
    const driver = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'works_accession_number_unique',
    });
    const wrapped = new Error('Failed query: insert ...', { cause: driver });
    expect(postgresErrorOf(wrapped)).toEqual({
      code: '23505',
      constraint: 'works_accession_number_unique',
    });
  });

  it('parses the SQLState out of a Data API error message', () => {
    const dataApi = Object.assign(
      new Error(
        'ERROR: insert or update on table "collections" violates foreign key constraint ' +
          '"collections_representative_work_id_fk"\n  Detail: Key ... is not present; SQLState: 23503',
      ),
      { name: 'BadRequestException' },
    );
    expect(postgresErrorOf(new Error('Failed query', { cause: dataApi }))).toEqual({
      code: '23503',
      constraint: 'collections_representative_work_id_fk',
    });
  });

  it('ignores errors that are not from PostgreSQL', () => {
    expect(postgresErrorOf(new Error('boom'))).toBeUndefined();
    expect(postgresErrorOf(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBeUndefined();
    expect(postgresErrorOf('nope')).toBeUndefined();
  });
});
