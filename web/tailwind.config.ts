import type { Config } from 'tailwindcss';

const config: Config = {
  darkMode: 'class',
  content: [
    './app/**/*.{ts,tsx}',
    './components/**/*.{ts,tsx}',
    './lib/**/*.{ts,tsx}',
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
        display: ['"Space Grotesk"', 'Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
      colors: {
        brand: {
          50: '#ecfdf5',
          100: '#d1fae5',
          200: '#a7f3d0',
          300: '#6ee7b7',
          400: '#34d399',
          500: '#10b981',
          600: '#059669',
          700: '#047857',
        },
        px: {
          bg: '#070B14',
          bg2: '#0B1220',
          surface: '#111B2D',
          elevated: '#172338',
          primary: '#3678FF',
          cyan: '#00D9FF',
          success: '#00D69B',
          danger: '#FF526D',
          purple: '#985EFF',
          violet: '#7445F5',
          orange: '#FFB547',
          ink: '#F4F7FF',
          muted: '#8C9AB3',
          line: 'rgba(255,255,255,0.08)',
        },
      },
      boxShadow: {
        glow: '0 0 0 1px rgba(54,120,255,0.18), 0 12px 40px -12px rgba(54,120,255,0.45)',
        card: '0 0 0 1px rgba(148,163,184,0.08), 0 18px 40px -24px rgba(2,6,23,0.9)',
        neon: '0 0 0 1px rgba(0,217,255,0.18), 0 0 24px rgba(0,217,255,0.18), 0 18px 40px -20px rgba(54,120,255,0.35)',
        premium: '0 24px 80px -32px rgba(54,120,255,0.45), 0 0 0 1px rgba(255,255,255,0.06)',
      },
      backgroundImage: {
        'hero-grid': 'radial-gradient(circle at 1px 1px, rgba(148,163,184,0.14) 1px, transparent 0)',
        'premium-radial':
          'radial-gradient(1200px 600px at 10% -10%, rgba(54,120,255,0.20), transparent 50%), radial-gradient(900px 500px at 100% 0%, rgba(152,94,255,0.16), transparent 45%), radial-gradient(700px 400px at 50% 100%, rgba(0,217,255,0.12), transparent 55%)',
        'mesh-gradient':
          'radial-gradient(at 8% 8%, rgba(54,120,255,0.18) 0px, transparent 45%), radial-gradient(at 92% 4%, rgba(152,94,255,0.16) 0px, transparent 40%), radial-gradient(at 50% 100%, rgba(0,217,255,0.12) 0px, transparent 45%)',
      },
      animation: {
        'fade-in': 'fadeIn .5s ease both',
        'rise-in': 'riseIn .55s ease both',
        'pulse-glow': 'pulseGlow 2.8s ease-in-out infinite',
        shimmer: 'shimmer 1.6s linear infinite',
      },
      keyframes: {
        fadeIn: { from: { opacity: '0' }, to: { opacity: '1' } },
        riseIn: { from: { opacity: '0', transform: 'translateY(12px)' }, to: { opacity: '1', transform: 'translateY(0)' } },
        pulseGlow: {
          '0%,100%': { boxShadow: '0 0 0 1px rgba(59,130,246,0.18), 0 0 0 rgba(6,214,245,0)' },
          '50%': { boxShadow: '0 0 0 1px rgba(6,214,245,0.28), 0 0 28px rgba(59,130,246,0.22)' },
        },
        shimmer: { from: { backgroundPosition: '200% 0' }, to: { backgroundPosition: '-200% 0' } },
      },
      borderRadius: {
        xl: '0.875rem',
        '2xl': '1rem',
      },
    },
  },
  plugins: [],
};

export default config;
