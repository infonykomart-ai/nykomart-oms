using System.Windows;

namespace NYKOMART.Tracker.App;

public partial class ConsentWindow : Window
{
    public ConsentWindow()
    {
        InitializeComponent();
    }

    private void AcceptButton_Click(object sender, RoutedEventArgs e)
    {
        if (ConsentCheck.IsChecked != true)
        {
            MessageBox.Show("Please tick the consent checkbox to continue.", "Consent required",
                MessageBoxButton.OK, MessageBoxImage.Information);
            return;
        }
        DialogResult = true;
    }

    private void DeclineButton_Click(object sender, RoutedEventArgs e)
    {
        DialogResult = false;
    }
}
