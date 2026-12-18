// Copyright 2019 Northwestern University
// SPDX-License-Identifier: Apache-2.0
//
// Vendored from samvera/serverless-iiif src/contracts.ts at
// 98f20a27a5830e1eb34ef4280cc1f88718513340 (see LICENSE and README.md in this directory).
// Modified by Cloud Digital Library contributors, 2026: type-only imports.

import type {
  APIGatewayProxyStructuredResultV2,
  Context,
  LambdaFunctionURLEvent,
} from 'aws-lambda';

export type LambdaEvent = LambdaFunctionURLEvent;
export type LambdaContext = Context;
export type LambdaResponse = Omit<APIGatewayProxyStructuredResultV2, 'body'> & {
  body?: string | Buffer | Uint8Array | undefined;
};
