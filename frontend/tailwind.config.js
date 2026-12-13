/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: '#080B12',
        panel: '#0D111B',
        panel2: '#121927',
        neon: '#FF7900',
        neon2: '#FF951E',
        neon3: '#FFB347',
        fg: '#F5F7FA',
        muted: '#AAB4C5',
        faint: '#738096',
        ok: '#36D399',
        warn: '#FFBD4A',
        err: '#FF5C70',
        info: '#55A8FF',
      },
      boxShadow: {
        neon: '0 0 24px rgba(255,121,0,.22)',
        card: '0 12px 32px rgba(0,0,0,.45)',
      },
      borderRadius: {
        glass: '1.25rem',
      },
    },
  },
  plugins: [],
};
