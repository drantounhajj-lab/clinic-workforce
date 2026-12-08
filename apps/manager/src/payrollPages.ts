// PostgREST may cap a response below the requested range. Advance by actual rows.
export async function payrollPages<T extends {id:string}>(
  fetchPage: (start:number, end:number) => PromiseLike<{data:T[] | null; error:unknown; count:number | null}>,
  incomplete: string,
): Promise<T[]> {
  const rows:T[] = [];
  const seen = new Set<string>();
  let expected: number | null = null;
  do {
    const {data, error, count} = await fetchPage(rows.length, rows.length + 499);
    if (error) throw error;
    if (!data || count === null || (expected !== null && count !== expected)
      || (!data.length && rows.length < count)) throw new Error(incomplete);
    expected = count;
    for (const row of data) {
      if (seen.has(row.id)) throw new Error(incomplete);
      seen.add(row.id);
      rows.push(row);
    }
    if (rows.length > count) throw new Error(incomplete);
  } while (rows.length < expected);
  return rows;
}
