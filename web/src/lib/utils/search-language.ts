const ARABIC_SCRIPT = /[\u{0600}-\u{06FF}\u{0750}-\u{077F}\u{08A0}-\u{08FF}\u{FB50}-\u{FDFF}\u{FE70}-\u{FEFF}]/u;
const LATIN_SCRIPT = /[A-Za-z\u{00C0}-\u{024F}]/u;

export const getSearchQueryLanguage = (query: string | undefined, requested: string | undefined) => {
  if (query && ARABIC_SCRIPT.test(query)) {
    return 'ar';
  }
  if (query && requested?.toLowerCase().startsWith('ar') && LATIN_SCRIPT.test(query)) {
    return 'en';
  }
  return requested || 'en';
};
