export const GENDER_OPTIONS = ['Male', 'Female', 'Other'] as const;

export type Gender = typeof GENDER_OPTIONS[number];

export type GenderValidation =
  | { valid: true; value: Gender }
  | { valid: false; error: string };

const isGender = (value: string): value is Gender =>
  GENDER_OPTIONS.some((option) => option === value);

export const validateGender = (value: unknown): GenderValidation => {
  if (typeof value !== 'string' || !value.trim()) {
    return { valid: false, error: 'Gender is required.' };
  }

  const gender = value.trim();
  if (!isGender(gender)) {
    return { valid: false, error: 'Select a valid Gender: Male, Female, or Other.' };
  }

  return { valid: true, value: gender };
};