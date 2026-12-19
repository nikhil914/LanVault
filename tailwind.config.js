/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/desktop/**/*.{html,tsx,ts}', './src/mobile/**/*.{html,tsx,ts}', './src/cast/**/*.{html,tsx,ts}'],
  theme: {
    extend: {
      colors: {
        vault: {
          950: '#070b14',
          900: '#0b1220',
          800: '#121b2e',
          700: '#1a2740',
          500: '#3b82f6',
          400: '#60a5fa'
        }
      },
      fontFamily: {
        sans: ['Segoe UI', 'system-ui', 'sans-serif']
      }
    }
  },
  plugins: []
};
