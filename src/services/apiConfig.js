// Production catalog reads use the signing proxy; npm start retains direct
// defaults and the existing local-development override.
export const CATALOG_API_BASE_URL = process.env.NODE_ENV === 'development'
  ? process.env.REACT_APP_OLD_CS_API_URL || 'https://obkg1pw61g.execute-api.us-west-2.amazonaws.com/prod/cs'
  : '/api/cs';
