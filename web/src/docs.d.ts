declare module '*.md' {
  const page: { readonly title: string; readonly html: string };
  export default page;
}
