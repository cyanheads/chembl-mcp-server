/**
 * @fileoverview Identifier shapes accepted by ChEMBL's molecule lookup.
 * @module services/chembl/molecule-identifiers
 */

/** Canonical database ID. A lowercase ID remains a name query in molecule search. */
export const CHEMBL_ID = /^CHEMBL\d+$/;

/** Standard InChIKey in any ASCII letter case. The lookup takes its uppercase form. */
export const INCHI_KEY = /^[A-Za-z]{14}-[A-Za-z]{10}-[A-Za-z]$/;
