import ts from 'typescript-eslint';
export default ts.config({ignores:['**/.next/**','**/next-env.d.ts','**/dist/**']}, ...ts.configs.recommended);
