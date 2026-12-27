import { ChangeDetectorRef, Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Meta, Title } from '@angular/platform-browser';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';

import { AuthService } from '../../../services/auth.service';
import { SIGNUP_SOURCE_OPTIONS, SignupSource } from '../../../models/user.model';
import { getAuthErrorMessage } from '../../../utils/auth-error.utils';
import { FIRST_RECEIPT_PATH, FIRST_RECEIPT_SIGNUP, rememberFirstReceiptEntry } from '../../../utils/first-receipt-entry';

@Component({
  selector: 'app-register',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterLink],
  templateUrl: './register.component.html',
  styleUrl: './register.component.css'
})
export class RegisterComponent {
  private readonly formBuilder = inject(FormBuilder);
  private readonly authService = inject(AuthService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly title = inject(Title);
  private readonly meta = inject(Meta);

  readonly form = this.formBuilder.group({
    firstName: ['', Validators.required],
    lastName: ['', Validators.required],
    email: ['', [Validators.required, Validators.email]],
    password: ['', [Validators.required, Validators.minLength(6)]],
    signupSource: ['']
  });

  readonly signupSourceOptions = SIGNUP_SOURCE_OPTIONS;
  readonly startsWithReceipt = this.route.snapshot.queryParamMap.get('start') === FIRST_RECEIPT_SIGNUP.start;
  readonly signInParams = this.startsWithReceipt ? { redirect: FIRST_RECEIPT_PATH } : null;

  isSubmitting = false;
  errorMessage = '';

  constructor() {
    this.authService.preparePopupSignIn();
    this.title.setTitle('Create Account - ReceiptNest');
    this.meta.updateTag({ name: 'description', content: 'Create your ReceiptNest account.' });
    this.meta.updateTag({ name: 'robots', content: 'noindex, follow' });
    this.meta.updateTag({ name: 'googlebot', content: 'noindex, follow' });
  }

  async submit() {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    this.errorMessage = '';
    this.isSubmitting = true;

    try {
      const { firstName, lastName, email, password } = this.form.getRawValue();
      const credential = await this.authService.registerUser({
        firstName: firstName ?? '',
        lastName: lastName ?? '',
        email: email ?? '',
        password: password ?? '',
        signupSource: this.selectedSignupSource()
      });
      if (this.startsWithReceipt) rememberFirstReceiptEntry(credential.user.uid);
      await this.router.navigateByUrl('/verify', { state: { email: email ?? '', startsWithReceipt: this.startsWithReceipt } });
    } catch (error: any) {
      this.errorMessage = getAuthErrorMessage(
        error,
        'register',
        'Could not create your account right now. Please try again.'
      );
    } finally {
      this.isSubmitting = false;
      this.detectChanges();
    }
  }

  async signInWithGoogle() {
    this.errorMessage = '';
    this.isSubmitting = true;

    try {
      await this.authService.loginWithGoogle(this.selectedSignupSource());
      await this.router.navigateByUrl(this.startsWithReceipt ? FIRST_RECEIPT_PATH : '/app');
    } catch (error: any) {
      this.errorMessage = getAuthErrorMessage(error, 'provider', 'Unable to continue with Google right now.');
    } finally {
      this.isSubmitting = false;
      this.detectChanges();
    }
  }

  async signInWithApple() {
    this.errorMessage = '';
    this.isSubmitting = true;

    try {
      await this.authService.loginWithApple(this.selectedSignupSource());
      await this.router.navigateByUrl(this.startsWithReceipt ? FIRST_RECEIPT_PATH : '/app');
    } catch (error: any) {
      this.errorMessage = getAuthErrorMessage(error, 'provider', 'Unable to continue with Apple right now.');
    } finally {
      this.isSubmitting = false;
      this.detectChanges();
    }
  }

  private detectChanges(): void {
    this.cdr.detectChanges();
  }

  private selectedSignupSource(): SignupSource {
    return (this.form.controls.signupSource.value || 'not_answered') as SignupSource;
  }
}
