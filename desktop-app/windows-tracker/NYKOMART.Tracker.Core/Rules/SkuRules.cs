using System.Text.RegularExpressions;

namespace NYKOMART.Tracker.Core.Rules;

/// <summary>
/// Extracts product SKU codes from approved folder display names, relative
/// folder names and file names. Only metadata is read — never file contents.
/// Rules mirror the server SKU pattern so false English words (for example
/// "photo 1") are not sent as SKUs.
/// </summary>
public static class SkuRules
{
    private static readonly Regex SkuPattern = new(
        @"(?<![A-Z0-9])[A-Z]{2,5}(?:-[A-Z]{1,4})*[-\s]?\d{1,3}[A-Z]?(?![A-Z0-9])",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private static readonly Regex PrefixPattern = new(
        @"^([A-Za-z]+(?:-[A-Za-z]+)*[-\s]?)",
        RegexOptions.Compiled);

    private static readonly Regex DigitPattern = new(@"\d", RegexOptions.Compiled);

    private static readonly HashSet<string> BlockedPrefixes = new(StringComparer.OrdinalIgnoreCase)
    {
        "AND", "FOR", "THE", "WITH", "FROM", "PER", "VIA", "ETC", "ARE", "WAS", "HAS", "NOT", "BUT", "ALL",
        "NEW", "OLD", "PHOTO", "PHOTOS", "IMAGE", "IMAGES", "VIDEO", "VIDEOS", "PAGE", "PAGES", "POST", "POSTS",
        "ITEM", "ITEMS", "SIZE", "QTY", "TOTAL", "ORDER", "ORDERS", "DAY", "DAYS", "WEEK", "MONTH", "YEAR",
        "MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN",
        "LISTING", "LISTINGS", "UPDATE", "SOCIAL", "MEDIA", "MAIL", "TRACKING", "INVOICE", "INVOICES", "BILL", "BILLS",
        "DESIGN", "SKU", "SKUS", "PRODUCT", "PRODUCTS", "DONE", "SENT", "MADE", "ADD", "ADDED"
    };

    // Month names in normal case ("Oct-12") are dates. All-caps ("OCT-01") is a SKU.
    private static readonly HashSet<string> MonthPrefixes = new(StringComparer.OrdinalIgnoreCase)
    {
        "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"
    };

    private static bool IsStrongPrefix(string rawPrefix)
    {
        var letters = rawPrefix.TrimEnd('-', ' ');
        if (letters.Length == 0) return false;
        var firstWord = letters.Split('-', ' ')[0];
        var upper = firstWord.ToUpperInvariant();
        if (BlockedPrefixes.Contains(upper)) return false;
        if (MonthPrefixes.Contains(upper) && firstWord != upper) return false;
        return true;
    }

    /// <summary>Returns up to <paramref name="max"/> unique normalized SKU codes.</summary>
    public static IReadOnlyList<string> Extract(string? text, int max = 10)
    {
        if (string.IsNullOrWhiteSpace(text) || max <= 0) return Array.Empty<string>();
        var found = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (Match match in SkuPattern.Matches(text))
        {
            if (!DigitPattern.IsMatch(match.Value)) continue;
            var prefix = PrefixPattern.Match(match.Value);
            if (!prefix.Success || !IsStrongPrefix(prefix.Groups[1].Value)) continue;
            var sku = Regex.Replace(match.Value.Trim().ToUpperInvariant(), @"\s+", "-");
            sku = Regex.Replace(sku, @"-+", "-");
            found.Add(sku);
            if (found.Count >= max) break;
        }
        return found.ToList();
    }

    /// <summary>Joins SKUs from several names (folder name + relative folders + file name).</summary>
    public static string? ExtractJoined(params string?[] texts)
    {
        var all = new List<string>();
        foreach (var text in texts)
        {
            foreach (var sku in Extract(text))
            {
                if (!all.Contains(sku, StringComparer.OrdinalIgnoreCase)) all.Add(sku);
                if (all.Count >= 10) break;
            }
            if (all.Count >= 10) break;
        }
        return all.Count > 0 ? string.Join(",", all) : null;
    }
}
