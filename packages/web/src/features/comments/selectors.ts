// data-testid values of the comments feature beyond the frozen §8.10 table (app/testids.ts). Plain constants
// with no imports, so the Playwright specs in e2e/comments can use them without loading any component.

/** The [批注] button of the draft card (the floating bar's button owns T.addComment). */
export const DRAFT_SUBMIT_TESTID = 'comment-draft-submit';
